// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title SimpleAMM — constant-product pool (x*y=k) for a tokenA/tokenB pair.
/// @notice 30 bps swap fee retained in the pool. Spot price is tokenB per tokenA, scaled 1e18.
contract SimpleAMM {
    IERC20Minimal public immutable tokenA;
    IERC20Minimal public immutable tokenB;

    uint256 public reserveA;
    uint256 public reserveB;

    uint256 public constant FEE_BPS = 30;

    event LiquidityAdded(address indexed provider, uint256 amountA, uint256 amountB);
    event Swap(address indexed trader, bool aForB, uint256 amountIn, uint256 amountOut);

    constructor(address _tokenA, address _tokenB) {
        require(_tokenA != address(0) && _tokenB != address(0), "zero token");
        require(_tokenA != _tokenB, "same token");
        tokenA = IERC20Minimal(_tokenA);
        tokenB = IERC20Minimal(_tokenB);
    }

    function addLiquidity(uint256 amountA, uint256 amountB) external {
        require(amountA > 0 && amountB > 0, "zero amount");
        require(tokenA.transferFrom(msg.sender, address(this), amountA), "transfer A failed");
        require(tokenB.transferFrom(msg.sender, address(this), amountB), "transfer B failed");
        reserveA += amountA;
        reserveB += amountB;
        emit LiquidityAdded(msg.sender, amountA, amountB);
    }

    function swapAForB(uint256 amountIn) external returns (uint256 amountOut) {
        amountOut = _quote(amountIn, reserveA, reserveB);
        require(amountOut > 0, "zero output");
        require(tokenA.transferFrom(msg.sender, address(this), amountIn), "transfer in failed");
        reserveA += amountIn;
        reserveB -= amountOut;
        require(tokenB.transfer(msg.sender, amountOut), "transfer out failed");
        emit Swap(msg.sender, true, amountIn, amountOut);
    }

    function swapBForA(uint256 amountIn) external returns (uint256 amountOut) {
        amountOut = _quote(amountIn, reserveB, reserveA);
        require(amountOut > 0, "zero output");
        require(tokenB.transferFrom(msg.sender, address(this), amountIn), "transfer in failed");
        reserveB += amountIn;
        reserveA -= amountOut;
        require(tokenA.transfer(msg.sender, amountOut), "transfer out failed");
        emit Swap(msg.sender, false, amountIn, amountOut);
    }

    /// @notice Spot price of tokenA denominated in tokenB, scaled by 1e18.
    function getSpotPrice() external view returns (uint256) {
        require(reserveA > 0, "no liquidity");
        return (reserveB * 1e18) / reserveA;
    }

    function _quote(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) internal pure returns (uint256) {
        require(reserveIn > 0 && reserveOut > 0, "no liquidity");
        uint256 amountInAfterFee = amountIn - ((amountIn * FEE_BPS) / 10000);
        return (amountInAfterFee * reserveOut) / (reserveIn + amountInAfterFee);
    }
}
